import { it, expect } from 'vitest'
import { activityMillis, recentEntries, recentSection, recentSections, recentAge } from '../../../internal/web/static/app/phoneRecent.js'

const at = iso => Date.parse(iso)

it('takes the first usable time and ignores the Go zero time', () => {
  expect(activityMillis('0001-01-01T00:00:00Z', '', '2026-12-01T10:00:00Z')).toBe(at('2026-12-01T10:00:00Z'))
  expect(activityMillis(undefined, 'nope')).toBe(0)
})

it('merges local and remote sessions newest first', () => {
  const entries = recentEntries(
    [{ session: { id: 'a', title: 'A' }, raw: { lastActivityAt: '2026-12-01T09:00:00Z' } },
     { session: { id: 'b', title: 'B' }, raw: { lastActivityAt: '0001-01-01T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' } }],
    [{ remote: { name: 'mac' }, session: { id: 'r', title: 'R', last_activity_at: '2026-12-01T11:00:00Z' } }])
  expect(entries.map(e => e.session.id)).toEqual(['r', 'a', 'b'])
  expect(entries[0].kind).toBe('remote')
})

it('splits into day sections in order', () => {
  const now = new Date(2026, 11, 2, 15, 0).getTime()
  const day = 86400000
  expect(recentSection(now - 60000, now)).toBe('Today')
  expect(recentSection(now - day, now)).toBe('Yesterday')
  expect(recentSection(now - 4 * day, now)).toBe('Previous 7 days')
  expect(recentSection(now - 20 * day, now)).toBe('Previous 30 days')
  expect(recentSection(now - 60 * day, now)).toBe('Older')
  expect(recentSection(0, now)).toBe('Older')
  const sections = recentSections([{ at: now - 1000 }, { at: now - 2000 }, { at: now - day }, { at: 0 }], now)
  expect(sections.map(s => [s.label, s.entries.length])).toEqual([['Today', 2], ['Yesterday', 1], ['Older', 1]])
})

it('shows a short age', () => {
  const now = Date.now()
  expect(recentAge(now - 10000, now)).toBe('now')
  expect(recentAge(now - 5 * 60000, now)).toBe('5m')
  expect(recentAge(now - 3 * 3600000, now)).toBe('3h')
  expect(recentAge(now - 2 * 86400000, now)).toBe('2d')
  expect(recentAge(0, now)).toBe('')
})
