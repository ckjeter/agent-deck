import { expect, it } from 'vitest'
import { searchMatches, timeMatches, nextTimeFilter } from '../../../internal/web/static/app/phoneTimeFilter.js'
import { rowTimeLabel } from '../../../internal/web/static/app/SessionChat.js'

it('matches every search word across the given texts, in any order', () => {
  expect(searchMatches('codex leader', 'leader', 'ops', 'codex')).toBe(true)
  expect(searchMatches('leader nope', 'leader', 'ops')).toBe(false)
  expect(searchMatches('', 'anything')).toBe(true)
  expect(searchMatches('trip', undefined, '/home/k/Trip-board')).toBe(true)
})

it('keeps sessions inside the time window and those with no known time', () => {
  const now = Date.now()
  const ago = days => new Date(now - days * 86400000).toISOString()
  expect(timeMatches({ lastActivityAt: ago(2) }, '3d', now)).toBe(true)
  expect(timeMatches({ last_activity_at: ago(5) }, '3d', now)).toBe(false)
  expect(timeMatches({ last_activity_at: ago(5) }, '7d', now)).toBe(true)
  expect(timeMatches({ lastActivityAt: '0001-01-01T00:00:00Z' }, 'today', now)).toBe(true)
  expect(timeMatches(undefined, '30d', now)).toBe(true)
  expect(nextTimeFilter('30d')).toBe('all')
})

it('labels a chat row with the clock time today and adds the date on other days', () => {
  const now = new Date(2026, 11, 24, 12, 0)
  expect(rowTimeLabel(new Date(2026, 11, 24, 8, 5).toISOString(), now)).toBe('08:05')
  expect(rowTimeLabel(new Date(2026, 11, 23, 23, 59).toISOString(), now)).toBe('12/23 23:59')
  expect(rowTimeLabel('', now)).toBe('')
})
