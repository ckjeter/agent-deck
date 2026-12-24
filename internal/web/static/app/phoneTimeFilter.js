// phoneTimeFilter.js -- the phone list's time filter and search match. The
// time filter is the TUI's `*` key: all, today, 3, 7 and 30 days, by last
// activity.
export const TIME_FILTERS = [
  ['all', 'All time'],
  ['today', 'Today'],
  ['3d', '3 days'],
  ['7d', '7 days'],
  ['30d', '30 days'],
]
export const TIME_FILTER_KEY = 'agentdeck.phone.timeFilter'

export function timeFilterLabel(key) {
  return (TIME_FILTERS.find(([k]) => k === key) || TIME_FILTERS[0])[1]
}

export function nextTimeFilter(key) {
  const i = TIME_FILTERS.findIndex(([k]) => k === key)
  return TIME_FILTERS[(i + 1) % TIME_FILTERS.length][0]
}

export function storedTimeFilter() {
  try {
    const v = localStorage.getItem(TIME_FILTER_KEY)
    return TIME_FILTERS.some(([k]) => k === v) ? v : 'all'
  } catch { return 'all' }
}

// Last activity as epoch ms, 0 when unknown. fields is the raw local session
// (lastActivityAt) or a remote row (last_activity_at). Go's zero time is
// before 1970 and counts as unknown.
export function activityMs(fields) {
  if (!fields) return 0
  for (const v of [fields.lastActivityAt, fields.last_activity_at, fields.lastAccessedAt, fields.last_accessed_at, fields.createdAt, fields.created_at]) {
    const ms = v ? Date.parse(v) : NaN
    if (ms > 0) return ms
  }
  return 0
}

// A session with no known activity time is kept, as in the TUI.
export function timeMatches(fields, filter, now = Date.now()) {
  if (!filter || filter === 'all') return true
  const at = activityMs(fields)
  if (!at) return true
  if (filter === 'today') {
    const d = new Date(now)
    return at >= new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const days = { '3d': 3, '7d': 7, '30d': 30 }[filter]
  return !days || at >= now - days * 86400000
}

// needle is trimmed and lowercased. Every word must appear somewhere in the
// given texts, in any order.
export function searchMatches(needle, ...texts) {
  if (!needle) return true
  const hay = texts.filter(Boolean).join(' ').toLowerCase()
  return needle.split(/\s+/).every(word => hay.includes(word))
}
