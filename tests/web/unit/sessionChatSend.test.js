import { h, options, render } from 'preact'
import { fireEvent, screen } from '@testing-library/preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionChat } from '../../../internal/web/static/app/SessionChat.js'
import { mutationsEnabledSignal, readOnlySignal } from '../../../internal/web/static/app/state.js'

const response = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
})
const emptyPage = () => response({ turns: [], through_cursor: 'end', before_cursor: '' })
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

let root
let timeline
let statuses
let posts
let coarse
const originalRAF = options.requestAnimationFrame

function mountChat(props = {}) {
  render(h(SessionChat, { sessionId: 'one', active: true, ...props }), root)
}

beforeEach(() => {
  root = document.body.appendChild(document.createElement('div'))
  options.requestAnimationFrame = callback => setTimeout(callback, 0)
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  coarse = false
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: coarse })))
  mutationsEnabledSignal.value = true
  readOnlySignal.value = false
  timeline = vi.fn(async () => emptyPage())
  statuses = vi.fn(async () => response({ sends: [] }))
  posts = vi.fn(async () => response({ send_id: 'send-1', state: 'queued' }, 202))
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    const path = String(url)
    if (path.includes('/timeline?')) return timeline(url, options)
    if (path.endsWith('/send-status')) return statuses(url, options)
    if (path.endsWith('/send')) return posts(url, options)
    throw new Error('unexpected request: ' + path)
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

it('hides the composer with mutations off and for remote sessions', async () => {
  mutationsEnabledSignal.value = false
  mountChat()
  await tick()
  expect(root.querySelector('.session-chat-shell')).not.toBeNull()
  expect(screen.queryByLabelText('Message')).toBeNull()
  render(null, root)

  mutationsEnabledSignal.value = true
  mountChat({ remoteName: 'oracle' })
  await tick()
  expect(root.querySelector('.session-chat-shell')).not.toBeNull()
  expect(screen.queryByLabelText('Message')).toBeNull()
  expect(posts).not.toHaveBeenCalled()
})

it('posts text and a client id, keeps text pending, then clears on 202', async () => {
  let accept
  posts.mockImplementationOnce(() => new Promise(resolve => {
    accept = () => resolve(response({ send_id: 'send-1', state: 'queued' }, 202))
  }))
  mountChat()
  await tick()
  const input = screen.getByLabelText('Message')
  fireEvent.input(input, { target: { value: 'hello agent' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(input.value).toBe('hello agent')
  expect(posts).toHaveBeenCalledTimes(1)
  const body = JSON.parse(posts.mock.calls[0][1].body)
  expect(body.text).toBe('hello agent')
  expect(body.client_id).toMatch(/^[a-f0-9]{32}$/)
  accept()
  await tick()
  expect(input.value).toBe('')
})

it('keeps the text and shows the server error after a failed post', async () => {
  posts.mockResolvedValueOnce(response({ error: { message: 'session is not running' } }, 409))
  mountChat()
  await tick()
  const input = screen.getByLabelText('Message')
  fireEvent.input(input, { target: { value: 'keep me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await tick()
  expect(input.value).toBe('keep me')
  expect(screen.getByRole('alert')).toHaveTextContent('session is not running')
})

it('reuses the client id when a failed post is retried', async () => {
  posts.mockRejectedValueOnce(new Error('offline'))
  mountChat()
  await tick()
  fireEvent.input(screen.getByLabelText('Message'), { target: { value: 'retry me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await tick()
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await tick()
  expect(posts).toHaveBeenCalledTimes(2)
  const first = JSON.parse(posts.mock.calls[0][1].body)
  const retry = JSON.parse(posts.mock.calls[1][1].body)
  expect(retry.client_id).toBe(first.client_id)
  expect(retry.text).toBe('retry me')
})

it('keeps the text after a timeout', async () => {
  posts.mockImplementationOnce((url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')))
  }))
  mountChat()
  await tick()
  const input = screen.getByLabelText('Message')
  fireEvent.input(input, { target: { value: 'still here' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await tick(15000)
  expect(input.value).toBe('still here')
  expect(screen.getByRole('alert')).toHaveTextContent('Send timed out')
})

it('polls unfinished sends and stops when the last one is final', async () => {
  statuses
    .mockResolvedValueOnce(response({ sends: [{ send_id: 'send-1', state: 'queued', final: false, message: 'waiting' }] }))
    .mockResolvedValueOnce(response({ sends: [{ send_id: 'send-1', state: 'landed', final: true, message: 'waiting' }] }))
  mountChat()
  await tick()
  expect(statuses).toHaveBeenCalledTimes(1)
  expect(screen.getByText('waiting')).toBeVisible()
  expect(screen.getByText('Queued')).toBeVisible()
  await tick(2000)
  expect(statuses).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('waiting')).toBeNull()
  await tick(10000)
  expect(statuses).toHaveBeenCalledTimes(2)
})

it('stops polling on unmount', async () => {
  statuses.mockResolvedValueOnce(response({ sends: [{ send_id: 'send-1', state: 'typing', final: false, message: 'waiting' }] }))
  mountChat()
  await tick()
  expect(statuses).toHaveBeenCalledTimes(1)
  render(null, root)
  await tick(10000)
  expect(statuses).toHaveBeenCalledTimes(1)
})

it('keeps failed sends with their errors and does not poll final rows', async () => {
  statuses.mockResolvedValueOnce(response({ sends: [
    { send_id: 'send-1', state: 'failed', final: true, message: 'not delivered', error: 'target busy' },
    { send_id: 'send-2', state: 'landed', final: true, message: 'already shown' },
  ] }))
  mountChat()
  await tick()
  expect(screen.getByText('not delivered')).toBeVisible()
  expect(screen.getByText('Failed: target busy')).toBeVisible()
  expect(screen.queryByText('already shown')).toBeNull()
  await tick(10000)
  expect(statuses).toHaveBeenCalledTimes(1)
})

it('sends on Enter but not Shift+Enter on a desktop', async () => {
  mountChat()
  await tick()
  const input = screen.getByLabelText('Message')
  fireEvent.input(input, { target: { value: 'keyboard' } })
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(posts).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  await tick()
  expect(posts).toHaveBeenCalledTimes(1)
})

it('uses Enter as a newline and the button to send on a touch screen', async () => {
  coarse = true
  mountChat()
  await tick()
  const input = screen.getByLabelText('Message')
  fireEvent.input(input, { target: { value: 'touch' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(posts).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await tick()
  expect(posts).toHaveBeenCalledTimes(1)
})
