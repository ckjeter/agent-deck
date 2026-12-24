// Chat row times: the label, and the swipe-left pull that reveals them.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'preact'
import { html } from 'htm/preact'
import { fireEvent, waitFor } from '@testing-library/preact'
import { SessionChat, rowTimeLabel, TIME_PULL_MAX } from '../../../internal/web/static/app/SessionChat.js'

let container
beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({
    turns: [{ id: 'u1', kind: 'user', body: 'hello', ts: '2026-12-24T08:05:00Z' }, { id: 'a1', kind: 'assistant', body: 'hi' }],
  }) })))
})
afterEach(() => {
  render(null, container)
  container.remove()
  vi.unstubAllGlobals()
})

it('labels a row with the clock time today and adds the date on other days', () => {
  const now = new Date(2026, 11, 24, 12, 0)
  expect(rowTimeLabel(new Date(2026, 11, 24, 8, 5).toISOString(), now)).toBe('08:05')
  expect(rowTimeLabel(new Date(2026, 11, 23, 23, 59).toISOString(), now)).toBe('12/23 23:59')
  expect(rowTimeLabel(new Date(2025, 0, 2, 7, 0).toISOString(), now)).toBe('2025/1/2 07:00')
  expect(rowTimeLabel('', now)).toBe('')
  expect(rowTimeLabel('0001-01-01T00:00:00Z', now)).toBe('')
})

it('pulls rows aside on a left drag and lets go back to zero', async () => {
  render(html`<${SessionChat} sessionId="s1" active=${true}/>`, container)
  await waitFor(() => expect(container.querySelector('.chat-time')).not.toBeNull())
  const list = container.querySelector('.session-chat')
  expect(container.querySelectorAll('.chat-time')).toHaveLength(1)
  const touch = (x, y) => ({ touches: [{ clientX: x, clientY: y }] })
  fireEvent.touchStart(list, touch(300, 100))
  fireEvent.touchMove(list, touch(240, 102))
  expect(list.style.getPropertyValue('--chat-pull')).toBe('48px')
  fireEvent.touchMove(list, touch(0, 102))
  expect(list.style.getPropertyValue('--chat-pull')).toBe(TIME_PULL_MAX + 'px')
  fireEvent.touchEnd(list)
  expect(list.style.getPropertyValue('--chat-pull')).toBe('0px')
  // A vertical drag is a scroll, not a pull.
  fireEvent.touchStart(list, touch(300, 100))
  fireEvent.touchMove(list, touch(290, 160))
  fireEvent.touchMove(list, touch(200, 160))
  expect(list.style.getPropertyValue('--chat-pull')).toBe('0px')
})
