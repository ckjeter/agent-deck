import { h, options, render } from 'preact'
import { fireEvent, screen } from '@testing-library/preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionChat } from '../../../internal/web/static/app/SessionChat.js'
import { mutationsEnabledSignal, readOnlySignal } from '../../../internal/web/static/app/state.js'

const json = (data, status = 200) => Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => data })
const accepted = (id, extra = {}) => () => json({ send_id: id, state: 'queued', final: false, created: true, ...extra }, 202)
const hang = init => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
// One send-status poll. Effects run a frame after render, so the poll is due just past 2 s.
const poll = () => tick(2100)
const record = (id, message, state, extra = {}) => ({
  send_id: id, sender: 'web', message, state, final: ['landed', 'failed', 'cancelled'].includes(state),
  created_at: new Date().toISOString(), ...extra,
})

let root, turns, statuses, replies, posts, statusCalls
const mount = (props = {}) => render(h(SessionChat, { key: 'one', sessionId: 'one', active: true, ...props }), root)
const box = () => screen.getByRole('textbox', { name: 'Message' })
const sendButton = () => screen.getByRole('button', { name: /^Send/ })
const type = text => fireEvent.input(box(), { target: { value: text } })

const originalRAF = options.requestAnimationFrame
beforeEach(() => {
  root = document.body.appendChild(document.createElement('div'))
  options.requestAnimationFrame = callback => setTimeout(callback, 0)
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  mutationsEnabledSignal.value = true
  readOnlySignal.value = false
  turns = []
  statuses = []
  replies = []
  posts = []
  statusCalls = 0
  vi.stubGlobal('fetch', vi.fn((url, init = {}) => {
    if (url.includes('/timeline?')) return json({ turns, through_cursor: 'end', before_cursor: '' })
    if (url.endsWith('/send-status')) {
      statusCalls++
      return json({ sends: statuses })
    }
    if (url.endsWith('/send')) {
      posts.push({ url, method: init.method, body: JSON.parse(init.body) })
      return replies.shift()(init)
    }
    throw new Error('unexpected fetch ' + url)
  }))
})
afterEach(() => {
  render(null, root)
  root.remove()
  options.requestAnimationFrame = originalRAF
  mutationsEnabledSignal.value = true
  readOnlySignal.value = false
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([
  ['mutations are off', () => { mutationsEnabledSignal.value = false }, {}, () => { mutationsEnabledSignal.value = true }],
  ['the server is read-only', () => { readOnlySignal.value = true }, {}, () => { readOnlySignal.value = false }],
  ['the session is remote', () => {}, { remoteName: 'box' }, () => mount()],
])('has no composer and reads no send status when %s', async (_, setup, props, undo) => {
  setup()
  mount(props)
  await tick(10000)
  expect(screen.getByRole('region', { name: 'Chat history' })).toBeVisible()
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
  expect(statusCalls).toBe(0)
  undo()
  await tick()
  expect(box()).toBeVisible()
  expect(statusCalls).toBe(1)
})

it('posts the text with a client_id, clears it on 202 and polls until the send lands', async () => {
  mount()
  await tick()
  expect(statusCalls).toBe(1)
  await tick(10000)
  expect(statusCalls).toBe(1)

  type('hello there')
  replies.push(accepted('S1'))
  fireEvent.click(sendButton())
  await tick()
  expect(posts).toHaveLength(1)
  expect(posts[0].url).toBe('/api/sessions/one/send')
  expect(posts[0].method).toBe('POST')
  expect(posts[0].body.text).toBe('hello there')
  expect(posts[0].body.client_id).toMatch(/^[0-9a-f]{32}$/)
  expect(box().value).toBe('')
  expect(screen.getByText('hello there')).toBeVisible()
  expect(screen.getByText('Queued until the session is ready')).toBeVisible()

  statuses = [record('S1', 'hello there', 'typing')]
  await poll()
  expect(statusCalls).toBe(2)
  expect(screen.getByText('Sending…')).toBeVisible()

  statuses = [record('S1', 'hello there', 'landed')]
  await poll()
  expect(statusCalls).toBe(3)
  expect(screen.queryByText('hello there')).toBeNull()
  await tick(20000)
  expect(statusCalls).toBe(3)
})

it('keeps the text on a failed POST and retries with the same client_id', async () => {
  mount()
  await tick()
  type('keep me')
  replies.push(() => json({ error: { code: 'INTERNAL_ERROR', message: 'failed to queue message' } }, 500))
  fireEvent.click(sendButton())
  await tick()
  expect(box().value).toBe('keep me')
  expect(screen.getByRole('alert')).toHaveTextContent('failed to queue message')
  await tick(60000)
  expect(posts).toHaveLength(1)

  replies.push(accepted('S2'))
  fireEvent.click(sendButton())
  await tick()
  expect(posts).toHaveLength(2)
  expect(posts[1].body.client_id).toBe(posts[0].body.client_id)
  expect(box().value).toBe('')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps the text when the POST times out and never resends on its own', async () => {
  mount()
  await tick()
  type('slow one')
  replies.push(hang)
  fireEvent.click(sendButton())
  await tick()
  expect(sendButton()).toBeDisabled()
  await tick(15000)
  expect(screen.getByRole('alert')).toHaveTextContent('No answer from the server')
  expect(box().value).toBe('slow one')
  await tick(120000)
  expect(posts).toHaveLength(1)

  replies.push(accepted('S3', { created: false }))
  fireEvent.click(sendButton())
  await tick()
  expect(posts).toHaveLength(2)
  expect(posts[1].body.client_id).toBe(posts[0].body.client_id)
  expect(box().value).toBe('')
})

it('uses a new client_id once the text changes after a failure', async () => {
  mount()
  await tick()
  type('first try')
  replies.push(() => Promise.reject(new TypeError('Failed to fetch')))
  fireEvent.click(sendButton())
  await tick()
  expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
  type('first try, edited')
  replies.push(accepted('S4'))
  fireEvent.click(sendButton())
  await tick()
  expect(posts[1].body.client_id).not.toBe(posts[0].body.client_id)
})

it('keeps a failed send with its reason and stops polling', async () => {
  mount()
  await tick()
  type('will fail')
  replies.push(accepted('S5'))
  fireEvent.click(sendButton())
  await tick()
  statuses = [record('S5', 'will fail', 'failed', { reason: 'target not running' })]
  await poll()
  expect(screen.getByText('Not sent: target not running')).toBeVisible()
  const calls = statusCalls
  await tick(30000)
  expect(statusCalls).toBe(calls)
  expect(screen.getByText('will fail')).toBeVisible()
})

it('shows unfinished web sends from before a reload, not old final ones or other senders', async () => {
  statuses = [
    record('OLD', 'old failure', 'failed', { reason: 'gone' }),
    record('CLI', 'from a conductor', 'queued', { sender: 'cli' }),
    record('Q1', 'still queued', 'queued'),
  ]
  mount()
  await tick()
  expect(screen.getByText('still queued')).toBeVisible()
  expect(screen.queryByText('old failure')).toBeNull()
  expect(screen.queryByText('from a conductor')).toBeNull()
  statuses = [record('Q1', 'still queued', 'landed')]
  await poll()
  expect(screen.queryByText('still queued')).toBeNull()
})

it('hides a pending send once its message shows in the timeline', async () => {
  mount()
  await tick()
  type('echo me')
  replies.push(accepted('S6'))
  fireEvent.click(sendButton())
  await tick()
  turns = [{ id: 'u1', kind: 'user', body: 'echo me', ts: new Date().toISOString() }]
  statuses = [record('S6', 'echo me', 'submitted')]
  await poll()
  expect(screen.getAllByText('echo me')).toHaveLength(1)
  expect(root.querySelector('.chat-send')).toBeNull()
})

it('stops polling send status on unmount', async () => {
  mount()
  await tick()
  type('pending')
  replies.push(accepted('S7'))
  fireEvent.click(sendButton())
  await tick()
  statuses = [record('S7', 'pending', 'queued')]
  await poll()
  const calls = statusCalls
  expect(calls).toBeGreaterThan(1)
  render(null, root)
  await tick(30000)
  expect(statusCalls).toBe(calls)
})

it('sends on Enter and keeps Shift+Enter for a new line on a desktop', async () => {
  mount()
  await tick()
  type('line one')
  expect(fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })).toBe(true)
  await tick()
  expect(posts).toHaveLength(0)
  replies.push(accepted('S8'))
  expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false)
  await tick()
  expect(posts).toHaveLength(1)
  expect(posts[0].body.text).toBe('line one')
})

it('keeps Enter as a new line on a touch screen and sends from the button', async () => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: query => ({ matches: query === '(pointer: coarse)' }) })
  try {
    mount()
    await tick()
    type('from a phone')
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(true)
    await tick()
    expect(posts).toHaveLength(0)
    replies.push(accepted('S9'))
    fireEvent.click(sendButton())
    await tick()
    expect(posts).toHaveLength(1)
  } finally {
    delete window.matchMedia
  }
})
