// phoneList.js -- pure helpers for the phone session list: the status
// filters, the search match and the selection key of a remote session.
import { sessionAttention } from './sessionAttention.js'

export const PHONE_FILTERS = [
  ['all', 'All'],
  ['running', 'Running'],
  ['waiting', 'Waiting for input'],
  ['attention', 'Needs attention'],
]

export function filterLabel(key) {
  return (PHONE_FILTERS.find(([k]) => k === key) || PHONE_FILTERS[0])[1]
}

export function statusMatches(session, filter) {
  if (filter === 'running') return session.status === 'running'
  if (filter === 'waiting') return session.status === 'waiting'
  if (filter === 'attention') return !!sessionAttention(session)
  return true
}

// needle is already trimmed and lowercased. extra is more text to search,
// such as the machine's name. Every word of the needle must appear somewhere
// in the title, group, tool, path, id or latest prompt, in any order.
export function searchMatches(session, needle, extra = '') {
  if (!needle) return true
  const raw = session.raw || session
  const hay = [session.title, session.group, session.tool, session.id, session.path, raw.projectPath,
    raw.latestPrompt, raw.latest_prompt, raw.command, extra].filter(Boolean).join(' ').toLowerCase()
  return needle.split(/\s+/).every(word => hay.includes(word))
}

// The TUI's `*` key: all, today, 3, 7 and 30 days, by last activity.
export const TIME_FILTERS = [
  ['all', 'All time'],
  ['today', 'Today'],
  ['3d', '3 days'],
  ['7d', '7 days'],
  ['30d', '30 days'],
]

export function timeFilterLabel(key) {
  return (TIME_FILTERS.find(([k]) => k === key) || TIME_FILTERS[0])[1]
}

export function nextTimeFilter(key) {
  const i = TIME_FILTERS.findIndex(([k]) => k === key)
  return TIME_FILTERS[(i + 1) % TIME_FILTERS.length][0]
}

// Last activity as epoch ms, 0 when unknown. A local row carries
// raw.lastActivityAt, a remote row last_activity_at. Go's zero time is
// before 1970 and counts as unknown.
export function sessionActivityMs(session) {
  const raw = session.raw || session
  for (const v of [raw.lastActivityAt, raw.last_activity_at, raw.lastAccessedAt, raw.last_accessed_at, raw.createdAt, raw.created_at]) {
    const ms = v ? Date.parse(v) : NaN
    if (ms > 0) return ms
  }
  return 0
}

// A session with no known activity time is kept, as in the TUI.
export function timeMatches(session, filter, now = Date.now()) {
  if (!filter || filter === 'all') return true
  const at = sessionActivityMs(session)
  if (!at) return true
  if (filter === 'today') {
    const d = new Date(now)
    return at >= new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const days = { '3d': 3, '7d': 7, '30d': 30 }[filter]
  return !days || at >= now - days * 86400000
}

// A remote session is selected as remote:<name>:<id>, each part URI-encoded,
// so neither part can contain the separator. App.js writes it as /s/<key>.
export function remoteSessionKey(remoteName, sessionId) {
  return 'remote:' + encodeURIComponent(remoteName) + ':' + encodeURIComponent(sessionId)
}

export function parseRemoteSessionKey(key) {
  const match = /^remote:([^:]+):([^:]+)$/.exec(key || '')
  if (!match) return null
  try {
    return { remoteName: decodeURIComponent(match[1]), sessionId: decodeURIComponent(match[2]) }
  } catch (_) {
    return null
  }
}
