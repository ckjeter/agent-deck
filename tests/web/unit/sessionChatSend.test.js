import { h, options, render } from 'preact'
import { fireEvent, screen } from '@testing-library/preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionChat } from '../../../internal/web/static/app/SessionChat.js'
import { mutationsEnabledSignal, readOnlySignal, sessionsSignal } from '../../../internal/web/static/app/state.js'

const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const requests = suffix => fetch.mock.calls.filter(([path]) => path.endsWith(suffix))
const pending = { send_id: 'send-1', state: 'queued', final: false, message: 'A prompt' }
const textbox = () => screen.getByRole('textbox', { name: 'Message' })
const sendButton = () => screen.getByRole('button', { name: 'Send' })
const type = text => fireEvent.input(textbox(), { target: { value: text } })
const postBodies = () => requests('/send').map(([, options]) => JSON.parse(options.body))

let root, status, post, turns
const originalRAF = options.requestAnimationFrame
const mount = (props = {}) => render(h(SessionChat, { sessionId: 'send-test', active: true, ...props }), root)
beforeEach(() => {
  root = document.body.appendChild(document.createElement('div'))
  options.requestAnimationFrame = callback => setTimeout(callback, 0)
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  mutationsEnabledSignal.value = true
  readOnlySignal.value = false
  sessionsSignal.value = []
  status = () => response({ sends: [] })
  post = () => response({ send_id: 'send-1', state: 'queued' }, 202)
  turns = []
  vi.stubGlobal('fetch', vi.fn(async (path, options) => {
    if (path.endsWith('/send')) return post(options)
    if (path.endsWith('/send-status')) return status(options)
    return response({ turns, through_cursor: 'end' })
  }))
})
afterEach(() => {
  render(null, root)
  root.remove()
  options.requestAnimationFrame = originalRAF
  mutationsEnabledSignal.value = true
  readOnlySignal.value = false
  sessionsSignal.value = []
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('shows the composer only for writable local sessions', async () => {
  mount()
  await tick()
  expect(textbox()).toBeVisible()
  mutationsEnabledSignal.value = false
  await tick()
  expect(screen.queryByRole('textbox')).toBeNull()
  mutationsEnabledSignal.value = true
  readOnlySignal.value = true
  await tick()
  expect(screen.queryByRole('textbox')).toBeNull()
  readOnlySignal.value = false
  mount({ remoteName: 'another-host' })
  await tick()
  expect(screen.queryByRole('textbox')).toBeNull()
  sessionsSignal.value = [{ id: 'send-test', sshHost: 'another-host' }]
  mount()
  await tick()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(requests('/send-status')).toHaveLength(1)
})

it('keeps exact text through failure and until 202, then clears after an explicit retry', async () => {
  let finish
  post = () => new Promise(resolve => { finish = resolve })
  mount()
  await tick()
  const text = ' A prompt\nwith a newline '
  type(text)
  fireEvent.click(sendButton())
  await tick()
  expect(textbox()).toHaveValue(text)
  expect(sendButton()).toBeDisabled()
  expect(postBodies()).toEqual([{ text, client_id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) }])
  finish(response({ error: { message: 'Server not reachable' } }, 503))
  await tick(3000)
  expect(textbox()).toHaveValue(text)
  expect(screen.getByRole('alert')).toHaveTextContent('Server not reachable')
  expect(postBodies()).toHaveLength(1)
  fireEvent.click(sendButton())
  await tick()
  expect(postBodies()).toEqual([postBodies()[0], postBodies()[0]])
  expect(textbox()).toHaveValue(text)
  finish(response({ send_id: 'send-1', state: 'queued' }, 202))
  await tick()
  expect(textbox()).toHaveValue('')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('times out without clearing text or issuing another POST', async () => {
  post = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
  })
  mount()
  await tick()
  type('A prompt')
  fireEvent.click(sendButton())
  await tick(30000)
  expect(screen.getByRole('alert')).toHaveTextContent(/timed out/i)
  expect(textbox()).toHaveValue('A prompt')
  expect(sendButton()).toBeEnabled()
  expect(postBodies()).toHaveLength(1)
})

it('polls only while sends are unfinished and keeps failures visible', async () => {
  mount({ sessionId: 'poll-send-test' })
  await tick()
  await tick(6000)
  expect(requests('/send-status')).toHaveLength(1)
  status = () => response({ sends: [pending] })
  type('A prompt')
  fireEvent.click(sendButton())
  await tick()
  expect(screen.getByText('Queued')).toBeVisible()
  expect(requests('/send-status')).toHaveLength(2)
  const failed = { send_id: 'send-2', message: 'Another prompt', state: 'failed', final: true, reason: 'Target stayed busy' }
  turns = [{ id: 'u', kind: 'user', body: 'A prompt' }]
  status = () => response({ sends: [{ ...pending, state: 'landed', final: true, landed_row_id: 'u' }, failed] })
  await tick(2000)
  expect(screen.getAllByText('A prompt')).toHaveLength(1)
  expect(screen.queryByText('Queued')).toBeNull()
  expect(screen.getByText('Target stayed busy')).toBeVisible()
  await tick(6000)
  expect(requests('/send-status')).toHaveLength(3)

  render(null, root)
  status = () => response({ sends: [] })
  mutationsEnabledSignal.value = false
  mount({ sessionId: 'poll-send-test' })
  await tick()
  expect(screen.getByText('Target stayed busy')).toBeVisible()
})

it('pauses status reads off screen and aborts the in-flight read on unmount', async () => {
  status = () => response({ sends: [pending] })
  mount({ sessionId: 'pause-send-test' })
  await tick()
  expect(screen.getByText('Queued')).toBeVisible()
  mount({ sessionId: 'pause-send-test', active: false })
  await tick(6000)
  expect(requests('/send-status')).toHaveLength(1)
  status = () => new Promise(() => {})
  mount({ sessionId: 'pause-send-test' })
  await tick()
  expect(requests('/send-status')).toHaveLength(2)
  const signal = requests('/send-status').at(-1)[1].signal
  render(null, root)
  expect(signal.aborted).toBe(true)
  await tick(6000)
  expect(requests('/send-status')).toHaveLength(2)
})

it('sends on desktop Enter and leaves Shift+Enter and touch Enter to the editor', async () => {
  const media = vi.fn(() => ({ matches: false }))
  vi.stubGlobal('matchMedia', media)
  mount()
  await tick()
  type('A prompt')
  expect(fireEvent.keyDown(textbox(), { key: 'Enter', shiftKey: true })).toBe(true)
  media.mockReturnValue({ matches: true })
  expect(fireEvent.keyDown(textbox(), { key: 'Enter' })).toBe(true)
  expect(postBodies()).toHaveLength(0)
  media.mockReturnValue({ matches: false })
  expect(fireEvent.keyDown(textbox(), { key: 'Enter', isComposing: true })).toBe(true)
  expect(postBodies()).toHaveLength(0)
  expect(fireEvent.keyDown(textbox(), { key: 'Enter' })).toBe(false)
  await tick()
  expect(postBodies()).toHaveLength(1)
})
